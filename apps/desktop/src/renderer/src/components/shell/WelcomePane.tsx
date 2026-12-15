import { Check, ChevronDown, Folder, FolderPlus, PlugZap, ServerCog } from 'lucide-react'
import { getLocale, isTargetDisabled, t } from '@qn/codex-client'
import { useMemo } from 'react'
import { cn } from '../../lib/cn'
import { isTargetActive, targetStateLabel } from '../../lib/targetStatus'
import { recentThreads } from '../../lib/threadPrefs'
import { threadKey, type ThreadSummary } from '../../lib/threads'
import { formatRelative } from '../../lib/time'
import { currentThreads, threadListFor, useCodex } from '../../store/codex'
import { useProjects } from '../../store/projects'
import { needsSshPassword, useTargets } from '../../store/targets'
import { useThreadPrefs } from '../../store/threadPrefs'
import { useUi } from '../../store/ui'
import { AgentIcon } from '../AgentIcon'
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from '../primitives'
import { targetDisplayName } from '../targetName'
import { Logo } from './Logo'
import { useThreadChangeLabel } from './useThreadChangeLabel'

/**
 * 新会话草稿页（参考 Codex 的 "Let's build"）：大标题 + 项目切换，输入框在下方，直接打字即可开始。
 * 只有走不下去时才给一个主操作：目标未连接 → 连接；没有项目 → 添加项目。
 */
const RECENT_LIMIT = 3

/** 第一次对话的示例：只读或说明类，点错也不会改动文件。 */
const EXAMPLE_PROMPTS = [
  t('介绍一下这个项目是做什么的'),
  t('告诉我怎么把这个项目运行起来'),
  t('看看有没有明显的问题，先不要改'),
]

export type WelcomeActions = { onConnect: (id: string) => void; onAddTarget: () => void }

export function WelcomePane({ onConnect, onAddTarget, excludeThreadKey, onExample, hasDraft = false }: WelcomeActions & {
  excludeThreadKey?: string
  /** 把示例填进输入框，由用户自己发送；不传时不显示示例。 */
  onExample?: (text: string) => void
  /** 已有草稿时隐藏示例，避免覆盖；保留占位，输入第一个字时标题不跳动。 */
  hasDraft?: boolean
}) {
  const targets = useTargets((s) => s.targets)
  const selectedId = useTargets((s) => s.selectedId)
  const state = useTargets((s) => s.states[s.selectedId]?.state ?? 'idle')
  const projects = useProjects((s) => s.projects)
  const projectId = useProjects((s) => s.selectedId)
  const selectProject = useProjects((s) => s.select)
  const openPicker = useUi((s) => s.openDirectoryPicker)
  const threads = useCodex(currentThreads)
  // 列表读完确认没有对话才显示示例，避免老项目加载时闪一下。
  const threadsEmpty = useCodex((s) => {
    const list = s.currentTargetId ? threadListFor(s, s.currentTargetId, s.currentCwd) : undefined
    return !!list && !list.loading && !list.error && list.threads.every((thread) => threadKey(thread.agent, thread.id) === excludeThreadKey)
  })
  const prefs = useThreadPrefs((s) => s.byTarget[selectedId])
  const recent = useMemo(() => {
    // 终端新对话可能在首条消息前就已进入列表，先排除自身再取最近三条。
    const candidates = excludeThreadKey
      ? threads.filter((thread) => threadKey(thread.agent, thread.id) !== excludeThreadKey)
      : threads
    return recentThreads(candidates, prefs, RECENT_LIMIT)
  }, [threads, prefs, excludeThreadKey])
  const mixedAgents = new Set(recent.map((thread) => thread.agent)).size > 1

  const target = targets.find((item) => item.id === selectedId)
  const project = projects.find((item) => item.id === projectId)
  const active = isTargetActive(state)
  const targetName = target ? targetDisplayName(target) : t('本机')

  return (
    // flex-1 而不是 h-full：父级是 min-h-full 的弹性列，百分比高度解析不出来，内容会贴顶。
    <div className="qn-welcome flex flex-1 flex-col items-center justify-center px-4 pb-6 text-center">
      <div className="relative isolate">
        <div
          aria-hidden="true"
          className="qn-draft-glow pointer-events-none absolute -inset-20 -z-10"
          data-connection={!active || undefined}
        />
        <Logo size={56} className="qn-welcome-logo" />
      </div>
      <h1 className="mt-6 text-4xl font-semibold tracking-tight text-qn-text">{t('开始构建')}</h1>

      {active && projects.length > 0 && (
        <Menu>
          <MenuTrigger asChild>
            <button
              type="button"
              // 完整路径已在底部状态栏常驻，这里只在悬停时提示，避免同屏重复。
              data-qn-tip={project?.path}
              className="mt-3 inline-flex h-10 max-w-full items-center gap-2 rounded-lg px-3 text-lg text-qn-muted outline-none hover:bg-qn-hover hover:text-qn-text focus-visible:ring-1 focus-visible:ring-qn-outline-hover data-[state=open]:bg-qn-hover"
            >
              <Folder size={16} className="shrink-0" />
              <span className="truncate">{project?.name ?? t('选择项目')}</span>
              <ChevronDown size={15} className="shrink-0" />
            </button>
          </MenuTrigger>
          <MenuContent align="center" className="qn-chat-float max-h-[min(420px,60vh)] w-72 overflow-y-auto">
            <MenuLabel>{t('{target} 上的项目', { target: targetName })}</MenuLabel>
            {projects.map((item) => (
              <MenuItem
                key={item.id}
                icon={<Folder size={14} />}
                hint={item.id === projectId ? <Check size={14} className="text-qn-text" /> : undefined}
                data-qn-tip={item.path}
                onSelect={() => void selectProject(item)}
              >
                {item.name}
              </MenuItem>
            ))}
            <MenuSeparator />
            <MenuItem icon={<FolderPlus size={14} />} onSelect={() => openPicker()}>
              {t('添加项目…')}
            </MenuItem>
          </MenuContent>
        </Menu>
      )}

      {project && active && recent.length > 0 && (
        <nav aria-label={t('最近对话')} className="mt-8 w-full max-w-md text-left">
          <h2 className="px-3 pb-1 text-ui-sm text-qn-dim">{t('最近对话')}</h2>
          <ul className="flex flex-col gap-0.5">
            {recent.map((thread) => (
              <RecentThread key={threadKey(thread.agent, thread.id)} targetId={selectedId} thread={thread} showAgent={mixedAgents} />
            ))}
          </ul>
        </nav>
      )}

      {project && active && threadsEmpty && onExample && (
        <section aria-label={t('可以这样说')} className={cn('mt-6 flex w-full max-w-md flex-col items-center', hasDraft && 'invisible')}>
          <p className="text-ui-lg text-qn-muted">{t('在下面的输入框说出想做的事，或点一句试试：')}</p>
          <ul className="mt-3 flex w-full flex-col gap-1.5">
            {EXAMPLE_PROMPTS.map((text) => (
              <li key={text}>
                <button type="button" className="qn-button-subtle w-full text-ui-lg" onClick={() => onExample(text)}>{text}</button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {state === 'idle' && (
        <div className="mt-6 flex flex-col items-center gap-3">
          <p className="text-ui-lg text-qn-muted">
            {targetName}
            <span className="mx-1.5 text-qn-dim">·</span>
            <span>{isTargetDisabled(target) ? t('已禁用') : targetStateLabel[state]}</span>
          </p>
          <button
            type="button"
            className="qn-button inline-flex items-center gap-2 px-4 py-2 disabled:opacity-40"
            disabled={isTargetDisabled(target)}
            onClick={() => onConnect(selectedId)}
          >
            <PlugZap size={16} />
            {needsSshPassword(target)
              ? t('输入 SSH 密码')
              // 不用占位模板：过短的模板会让 translateMessage 误匹配其他以“连接”开头的提示。
              : [t('连接'), targetName].join(getLocale() === 'en' ? ' ' : '')}
          </button>
        </div>
      )}

      {active && projects.length === 0 && (
        <div className="mt-6 flex flex-col items-center gap-3">
          <p className="text-ui-lg text-qn-muted">{t('先添加一个项目文件夹，AI 就在这个文件夹里干活。也可以不选，直接开始聊。')}</p>
          <button type="button" className="qn-button inline-flex items-center gap-2 px-4 py-2" onClick={() => openPicker()}>
            <FolderPlus size={16} /> {t('添加项目')}
          </button>
        </div>
      )}

      <button
        type="button"
        className="mt-8 flex items-center gap-2 text-ui-lg text-qn-dim hover:text-qn-text"
        onClick={onAddTarget}
      >
        <ServerCog size={16} className="shrink-0" /> {t('项目在另一台电脑或服务器上？连接它')}
      </button>
    </div>
  )
}

function RecentThread({ targetId, thread, showAgent }: { targetId: string; thread: ThreadSummary; showAgent: boolean }) {
  const openThread = useCodex((s) => s.openThread)
  const changeLabel = useThreadChangeLabel(targetId, thread)
  return (
    <li>
      <button
        type="button"
        disabled={!!changeLabel}
        aria-busy={!!changeLabel}
        className="flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-left text-ui-lg text-qn-muted outline-none enabled:hover:bg-qn-hover enabled:hover:text-qn-text disabled:opacity-100! disabled:cursor-default! focus-visible:ring-1 focus-visible:ring-qn-outline-hover"
        onClick={() => void openThread(thread.id, thread.agent)}
      >
        {showAgent && <AgentIcon agent={thread.agent} size={13} />}
        <span className="min-w-0 flex-1 truncate">{thread.title || t('未命名对话')}</span>
        <span className={cn('shrink-0 text-ui-sm', !changeLabel && 'text-qn-dim')}>{changeLabel ?? formatRelative(thread.updatedAt)}</span>
      </button>
    </li>
  )
}
